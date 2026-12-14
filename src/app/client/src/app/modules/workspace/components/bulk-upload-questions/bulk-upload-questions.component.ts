
import { Component, OnInit, ViewChild, OnDestroy } from '@angular/core';
import { Router } from '@angular/router';
import { BulkUploadQuestionsService } from '../../services/bulk-upload/bulk-upload-questions.service';
import { ToasterService } from "@sunbird/shared";

@Component({
    selector: 'app-bulk-upload-questions',
    templateUrl: './bulk-upload-questions.component.html',
    styleUrls: ['./bulk-upload-questions.component.scss']
})
export class BulkUploadQuestionsComponent implements OnInit, OnDestroy {
    @ViewChild('modal') modal: any;
    currentStep: 'upload' | 'preview' | 'failure' | 'validation-error' = 'upload';
    selectedFile: File | null = null;
    showLoader = false;
    uploadResult: any = null;
    questions: any[] = [];
    failedQuestions: any[] = [];
    invalidQuestions: any[] = [];
    redirectOnDismiss = true;
    allowDismissNavigation = true;

    constructor(
        private router: Router,
        private bulkUploadQuestionsService: BulkUploadQuestionsService,
        private toasterService: ToasterService
    ) { }

    ngOnInit() {
    }

    ngOnDestroy() {
        this.allowDismissNavigation = false;

        if (this.modal && this.modal.deny) {
            this.modal.deny();
        }
    }

    onFileSelected(event: Event) {
        const MAX_FILE_SIZE = 5 * 1024 * 1024;
        const input = event.target as HTMLInputElement;

        if (input.files && input.files.length > 0) {
            const file = input.files[0];

            if (file.size > MAX_FILE_SIZE) {
                this.selectedFile = null;
                input.value = '';

                this.toasterService.error(
                    'File size must not exceed 5 MB.'
                );
                return;
            }

            this.selectedFile = file;
        }
    }

    goToCreate() {
        if (this.allowDismissNavigation) {
            this.router.navigate(['/workspace/content/create']);
        }
    }


    downloadSampleCsv() {
        const headers = ['SR', 'Question', 'Option1', 'IsOption1Correct', 'Option2', 'IsOption2Correct', 'Option3', 'IsOption3Correct', 'Option4', 'IsOption4Correct', 'Option5', 'IsOption5Correct', 'Option6', 'IsOption6Correct'];

        const sampleRow = ['1', 'Who was the first Governor of the Reserve Bank?', 'Sir Osborne Smith', 'TRUE', 'Sir James Taylor', 'FALSE', '', '', '', '', '', '', '', ''];

        const csvContent = [
            headers.join(','),
            sampleRow.join(',')
        ].join('\n');

        const blob = new Blob([csvContent], {
            type: 'text/csv;charset=utf-8;'
        });

        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');

        link.href = url;
        link.download = 'sample-mcq-questions.csv';
        link.click();

        window.URL.revokeObjectURL(url);
    }

    uploadQuestions() {
        if (!this.selectedFile || this.showLoader) {
            return;
        }
        this.showLoader = true;
        this.uploadResult = null;
        this.bulkUploadQuestionsService.uploadQuestions(this.selectedFile)
            .subscribe(
                (response) => {
                    this.showLoader = false;
                    this.uploadResult = response;
                    if (response.invalidRows > 0) {
                        this.invalidQuestions = response.results.filter(
                            question => !question.isValid
                        );

                        this.currentStep = 'validation-error';
                        return;
                    }

                    this.questions = response.results;
                    this.currentStep = 'preview';

                },
                (error) => {
                    this.showLoader = false;
                    console.error('CSV upload failed:', error);

                    const message = error.error?.message || 'CSV upload failed. Please try again.';

                    this.toasterService.error(message);
                }
            );
    }

    createMCQs() {
        if (this.showLoader || !this.questions.length || (this.currentStep == "failure" && !this.failedQuestions.length)) {
            return;
        }
        const uploadQuestions = this.currentStep == "failure" ? this.failedQuestions : this.questions;
        const payload = {
            questions: uploadQuestions.map(question => ({
                sr: question.sr,
                question: question.question,
                options: question.options.map(option => ({
                    text: option.text,
                    isCorrect: option.isCorrect
                }))
            }))
        };
        this.showLoader = true;

        this.bulkUploadQuestionsService
            .bulkCreateQuestions(payload.questions)
            .subscribe(
                (response) => {
                    this.showLoader = false;
                    const failedResults = (response.results || []).filter(
                        result => result.status === 'FAILED'
                    );
                    console.log("failedResults--------------", failedResults);
                    console.log("failedResults.length---------", failedResults.length);

                    if (failedResults.length === 0) {
                        this.redirectOnDismiss = false;
                        this.modal.deny('success');
                        this.router.navigate(['/workspace/content/draft/1']);
                        return;
                    }

                    this.failedQuestions = failedResults
                        .map(result => uploadQuestions.find(question => question.sr === result.sr))
                        .filter(Boolean);

                    this.currentStep = 'failure';
                },
                (error) => {
                    this.showLoader = false;
                    console.error('Bulk creation failed:', error);
                }
            );
    }

    reUpload() {
        this.selectedFile = null;
        this.questions = [];
        this.invalidQuestions = [];
        this.failedQuestions = [];
        this.uploadResult = null;
        this.currentStep = 'upload';
    }
}